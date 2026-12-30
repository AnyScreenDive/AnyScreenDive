import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

export interface StaticServeOptions {
  readonly immutable?: boolean;
  readonly directoryIndex?: string;
  readonly canonicalRoot?: string;
  readonly resolvedPath?: string;
}

const MIME_BY_EXT = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".jsonl", "application/x-ndjson; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".wasm", "application/wasm"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".m4v", "video/mp4"],
]);

function mimeTypeForPath(filePath: string): string {
  return MIME_BY_EXT.get(path.extname(filePath).toLowerCase()) ?? "application/octet-stream";
}

function isContained(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveUnder(rootDir: string, rel: string): string | null {
  if (rel.includes("\0")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const root = path.resolve(rootDir);
  const target = path.resolve(root, decoded.replace(/^\/+/, ""));
  return isContained(root, target) ? target : null;
}

async function statRegularFile(filePath: string) {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

async function safeRealPath(canonicalRoot: string, candidate: string): Promise<string | null> {
  const real = await realpath(candidate).catch(() => null);
  return real && isContained(canonicalRoot, real) ? real : null;
}

function etagFor(size: number, mtimeMs: number, encoding: "br" | "gzip" | null): string {
  const suffix = encoding ? `-${encoding}` : "";
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}${suffix}"`;
}

function parseByteRange(header: string, total: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if ((!rawStart && !rawEnd) || total === 0) return "unsatisfiable";
  const start = rawStart ? Number.parseInt(rawStart, 10) : Math.max(0, total - Number.parseInt(rawEnd!, 10));
  const end = rawStart && rawEnd ? Math.min(Number.parseInt(rawEnd, 10), total - 1) : total - 1;
  if (!rawStart && !(Number.parseInt(rawEnd!, 10) > 0)) return "unsatisfiable";
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
    return "unsatisfiable";
  }
  return { start, end };
}

function matchesIfRange(header: string, etag: string, mtimeMs: number): boolean {
  const trimmed = header.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || /^W\/"/i.test(trimmed)) {
    return !/^W\//i.test(trimmed) && trimmed === etag;
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) && parsedMs >= Math.floor(mtimeMs / 1000) * 1000;
}

export async function serveStaticFile(
  req: Request,
  rootDir: string,
  relativePath: string,
  opts: StaticServeOptions = {},
): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  let target = opts.resolvedPath ?? resolveUnder(rootDir, relativePath);
  if (!target) return new Response("Forbidden", { status: 403 });

  const canonicalRoot = opts.canonicalRoot ?? (await realpath(rootDir).catch(() => null));
  if (!canonicalRoot) return new Response("Not Found", { status: 404 });

  let realTarget = opts.resolvedPath && isContained(canonicalRoot, opts.resolvedPath) ? opts.resolvedPath : null;
  let fileStat = await statRegularFile(realTarget ?? target);
  if (!fileStat && opts.directoryIndex) {
    const idxTarget = resolveUnder(rootDir, path.posix.join(relativePath.replace(/^\/+/, ""), opts.directoryIndex));
    let idxStat = idxTarget ? await statRegularFile(idxTarget) : null;
    let resolvedIdx = idxTarget;
    if (!idxStat) {
      resolvedIdx = resolveUnder(rootDir, opts.directoryIndex);
      idxStat = resolvedIdx ? await statRegularFile(resolvedIdx) : null;
    }
    if (resolvedIdx && idxStat) {
      target = resolvedIdx;
      fileStat = idxStat;
      realTarget = null;
    }
  }
  if (!fileStat) return new Response("Not Found", { status: 404 });

  realTarget ??= await safeRealPath(canonicalRoot, target);
  if (!realTarget) return new Response("Forbidden", { status: 403 });

  const mime = mimeTypeForPath(target);
  const cacheControl =
    opts.immutable && !mime.startsWith("text/html") ? "public, max-age=31536000, immutable" : "no-cache";
  const rawEtag = etagFor(fileStat.size, fileStat.mtimeMs, null);
  const streamBody = (filePath: string, range?: { start: number; end: number }) =>
    method === "HEAD" ? null : (Readable.toWeb(createReadStream(filePath, range)) as ReadableStream);

  const rangeHeader = req.headers.get("range");
  const ifRangeHeader = req.headers.get("if-range");
  if (rangeHeader && (!ifRangeHeader || matchesIfRange(ifRangeHeader, rawEtag, fileStat.mtimeMs))) {
    const range = parseByteRange(rangeHeader, fileStat.size);
    if (range === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${fileStat.size}`,
          ETag: rawEtag,
        },
      });
    }
    if (range) {
      return new Response(streamBody(realTarget, range), {
        status: 206,
        headers: {
          "Content-Type": mime,
          "Content-Length": String(range.end - range.start + 1),
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${range.start}-${range.end}/${fileStat.size}`,
          "Cache-Control": cacheControl,
          ETag: rawEtag,
        },
      });
    }
  }

  let servePath = realTarget;
  let serveStat = fileStat;
  let encoding: "br" | "gzip" | null = null;
  const acceptEncoding = (req.headers.get("accept-encoding") ?? "").toLowerCase();
  for (const [name, ext] of [
    ["br", ".br"],
    ["gzip", ".gz"],
  ] as const) {
    if (!acceptEncoding.includes(name)) continue;
    const compStat = await statRegularFile(`${target}${ext}`);
    const compReal = compStat ? await safeRealPath(canonicalRoot, `${target}${ext}`) : null;
    if (compStat && compReal) {
      servePath = compReal;
      serveStat = compStat;
      encoding = name;
      break;
    }
  }

  const etag = etagFor(serveStat.size, serveStat.mtimeMs, encoding);
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "Content-Length": String(serveStat.size),
    "Cache-Control": cacheControl,
    ETag: etag,
    Vary: "Accept-Encoding",
    ...(encoding ? { "Content-Encoding": encoding } : { "Accept-Ranges": "bytes" }),
  };
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(streamBody(servePath), { status: 200, headers });
}
